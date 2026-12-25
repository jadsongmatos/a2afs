// The user's commands about keys, in a Pi session of theirs: /swarm revoke says that a key is not to be
// believed any more (revoked.ts), and /swarm new-key gives an agent of this computer a new one (changes.ts).
// Each asks once, and says what follows, and the first answer changes nothing. Without a screen neither
// does anything: `pi -p` is a command that any program can run, an agent's too, and only the user decides
// about keys. The guards refuse a command of an agent's that names either (../guard.ts).
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { homesHere } from "../home.ts";
import { publicKeyOf } from "../identity.ts";
import { attrValue } from "../ndb.ts";
import { shellPath } from "../paths.ts";
import { AUTHORS } from "../plan.ts";
import { agentDir, Registry } from "../registry.ts";
import { hostsPath, readHosts } from "../remote/hosts.ts";
import { Names } from "../remote/names.ts";
import { DEFAULT_AGENT, type SwarmSnapshot, USER } from "../types.ts";
import { giveKey, KeyChanges } from "./changes.ts";
import { onDay, type Revoked, revokedPath } from "./revoked.ts";

const ENTRY = "swarm-keys";
const NO = "No, leave it as it is";

/** The run of this session, if it has one. */
export interface OwnRun {
	snapshot(): SwarmSnapshot;
	/** Looks at the revoked keys now, and not a second later (../controller/revoked.ts). */
	readonly revoked?: { look(): void };
}

/** Whose key is meant: an agent's, by its name here, or that of the user of another computer. */
type Meant = Pick<Revoked, "pubkey" | "name" | "sys">;

/** What is known here of whose key is whose. */
class Owners {
	private readonly dir: string;
	private readonly names: Names;

	constructor(
		readonly registry: Registry,
		readonly env: NodeJS.ProcessEnv,
	) {
		this.dir = agentDir(env);
		this.names = Names.forHost(registry, env);
	}

	/** The key of an agent of this computer, or of another author that every run here has. */
	own(id: string): string | undefined {
		return homesHere(this.env).includes(id) ? publicKeyOf(id, this.env) : undefined;
	}

	/** The computers in the hosts file, whether they are accepted now or not. */
	computers(): { sys: string; pubkey: string }[] {
		return (readHosts(hostsPath(this.dir))?.entries ?? []).flatMap((e) => {
			const [sys, pubkey] = ["sys", "pubkey"].map((a) => attrValue(e, a)?.toLowerCase());
			return sys && pubkey ? [{ sys, pubkey }] : [];
		});
	}

	/** The key that the user means by an agent's name, a computer's, or the key itself. */
	meant(said: string): Meant | undefined {
		if (/^[0-9a-f]{64}$/.test(said)) return { pubkey: said, ...this.of(said) };
		const pubkey = this.own(said) ?? this.names.holder(said)?.pubkey;
		return pubkey ? { pubkey, name: said } : this.computers().find((c) => c.sys === said);
	}

	private of(pubkey: string): Pick<Meant, "name" | "sys"> {
		const name =
			homesHere(this.env).find((id) => this.own(id) === pubkey) ??
			this.names.of(pubkey)?.name ??
			KeyChanges.forAgentDir(this.dir).nameOf(pubkey);
		if (name) return { name };
		const sys = this.computers().find((c) => c.pubkey === pubkey)?.sys;
		return sys ? { sys } : {};
	}

	/** Whether an agent, by its name here, is one of another computer. */
	isFar(id: string): boolean {
		return this.own(id) === undefined && this.names.holder(id) !== undefined;
	}

	/** Whether a key is one that its owner had before the one it has now. */
	isOld({ pubkey, name }: Meant): boolean {
		const now = name && (this.own(name) ?? this.names.holder(name)?.pubkey);
		return now !== undefined && now !== pubkey;
	}

	/** A key in words, by whose it is. */
	called(m: Meant): string {
		const who = m.name === USER ? "you" : `@${m.name}`;
		if (m.name && this.isOld(m)) return `a key that ${who} had before`;
		if (m.name) return m.name === USER ? "your own key" : `the key of ${who}`;
		return m.sys ? `the key of the computer ${m.sys}` : "this key";
	}
}

/** Those of the authors that are agents, each in some of the runs: the coordinator, and default where there is none. */
const SOME: ReadonlyMap<string, string> = new Map([
	["coordinator", "Every run with a coordinator"],
	[DEFAULT_AGENT, "Every run without a coordinator"],
]);
/** Whether every run on this computer signs with the key of `id`. */
const inEvery = (id: string): boolean => AUTHORS.has(id) && !SOME.has(id);
/** The runs that sign with the key of an author that is no member, such as the user. */
const signing = (id: string): string => `${SOME.get(id) ?? "Every run"} on this computer signs with`;

/** Why there is no key by a name: an agent's or the user's is made when it is first needed. */
const noKey = (id: string): string =>
	AUTHORS.has(id)
		? `${id === USER ? "you have" : `@${id} has`} no key on this computer yet: it is made when a run first needs it`
		: `no agent of this computer is called ${id}`;

const capital = (text: string): string => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
const list = (items: string[]): string => items.map((x) => `- ${x}`).join("\n");

/** What follows once a key is revoked. */
function follows(m: Meant, owners: Owners): string {
	const { name, sys } = m;
	const again = `/swarm new-key ${name}`;
	if (sys)
		return `${list([
			`the connection with ${sys} ends, and its agents are not here any more;`,
			"it does not connect again with that key, though its entry stays in your hosts file.",
		])}\nOnce its user has a new key, put that in the entry.`;
	if (owners.isOld(m))
		return `No run changes: nothing is signed with it any more. But what it signed before counts for nothing then:\n${list(
			[
				"that the key which came after it is of the same agent: those that knew the agent by this one will not know it any more;",
				"a message that still waits in a mailbox.",
			],
		)}`;
	if (name && AUTHORS.has(name)) {
		const others = owners.computers().map((c) => c.sys);
		return `${signing(name)} it, so:\n${list([
			"those that are going end, and none starts. What was done until then stays;",
			...(name === USER ? ["no other computer is connected, and nobody takes what you write as yours;"] : []),
			`then ${again} makes a new one.`,
		])}${name === USER && others.length ? `\nThe computers of others accept it until their users take it out of their hosts files, so tell them at once: ${others.join(", ")}.` : ""}`;
	}
	const own = name !== undefined && !owners.isFar(name);
	return [
		"From then on nothing that is signed with it counts on this computer, in any run:",
		list([
			"no board takes a post or a letter of its, and it signs in nowhere;",
			"a run that it is in stops it;",
			"nobody is introduced by it, and a new key that it vouches for is not its agent's.",
		]),
		`What it posted until now stays, and whois says that its key is revoked, and when.${
			own
				? ` It takes part in no run until you give it a new key, with ${again}, and the agents that know it will not know that it is the same one.\n\nIf nobody else has its key, ${again} alone is enough: then they will.`
				: name
					? " It is an agent of another computer, whose user can give it a new key."
					: ""
		}`,
	].join("\n");
}

/** Every run on this host that goes now and needs the key of `id`: those that it is in, or all of them. */
function runsWith(id: string, own: OwnRun | undefined, registry: Registry): string[] {
	const every = inEvery(id);
	const now = own?.snapshot();
	// The registry has a run once it is up. This session knows of its own before that.
	const starting = now?.phase === "planned" && (every || now.plan.members.some((m) => m.id === id));
	const up = registry.entries().filter((e) => every || attrValue(e, "agent") === id);
	return [...new Set([...(starting ? [now.plan.id] : []), ...up.flatMap((e) => attrValue(e, "run") ?? [])])];
}

function busyText(id: string, runs: string[]): string {
	const what = AUTHORS.has(id)
		? `${signing(id)} ${id === USER ? "your key" : `the key of @${id}`}, and ${runs.length === 1 ? "one is" : `${runs.length} are`} going`
		: `@${id} is in a run that is going`;
	return `${what}: ${runs.join(", ")}. It keeps its key until ${runs.length === 1 ? "that run is" : "those runs are"} over, since the others there know it by that key: give it the new one then. If someone else may have its key, do not wait: /swarm revoke ${id} ${AUTHORS.has(id) ? "ends the runs" : "stops it there"} at once, and then it can have a new one.`;
}

/** What the user sends to the users of the computers that had this one's old key. */
function tellOthers(was: string, pubkey: string, others: string[]): string {
	if (!others.length)
		return `This computer has a new key: ${pubkey}\n\nYour hosts file has no other computer, so there is nobody to tell.`;
	return [
		`This computer has a new key: ${pubkey}`,
		`No other computer accepts it by itself, not even one that accepted the old key: someone who stole that could ask for the same. So its user has to change your entry in their hosts file, ~/.pi/agent/ndb/hosts. You have ${others.join(", ")} in yours. Send their users this, in a way that shows them it is you:`,
		`In the entry that has\n    pubkey=${was}\nput this in its place:\n    pubkey=${pubkey}`,
		"Until they do, their computers and yours do not connect.",
	].join("\n\n");
}

export function keyCommands(
	pi: Pick<ExtensionAPI, "appendEntry" | "registerEntryRenderer">,
	run: () => OwnRun | undefined,
	env: NodeJS.ProcessEnv = process.env,
) {
	pi.registerEntryRenderer<{ title: string; text: string }>(ENTRY, (entry, _options, theme) => ({
		render(width: number) {
			const d = entry.data;
			if (!d) return [];
			const wrap = (l: string) => (l ? wrapTextWithAnsi(l, Math.max(1, width)) : [""]);
			return [...wrap(theme.fg("accent", theme.bold(d.title))), ...d.text.split("\n").flatMap(wrap)];
		},
		invalidate() {},
	}));
	const registryNow = () => Registry.forAgentDir(agentDir(env));
	/** Whether the user can be asked. Without a screen, that nothing was done is the answer. */
	const canAsk = (ctx: ExtensionContext, command: string): boolean => {
		if (ctx.hasUI) return true;
		process.stderr.write(`${command} needs Pi's screen, where it asks you first: nothing was changed.\n`);
		process.exitCode = 1;
		return false;
	};
	const asked = async (ctx: ExtensionContext, question: string, yes: string): Promise<boolean> =>
		(await ctx.ui.select(question, [NO, yes], { blockedKind: "permission" })) === yes;

	/** What is revoked now, and how to take one back. */
	const showRevoked = () => {
		const registry = registryNow();
		const { revoked } = registry;
		const owners = new Owners(registry, env);
		const file = shellPath(revokedPath(agentDir(env)));
		const [keys, problems] = [revoked.list(), revoked.problems()];
		const lines = keys.map((r) => `${capital(owners.called(r))}${onDay(r.at)} (${r.pubkey.slice(0, 8)}…)`);
		const text = [
			keys.length
				? `Nothing that is signed with one of these counts on this computer:\n${list(lines)}`
				: "No key is revoked on this computer.",
			...(problems.length ? [`To put right:\n${list(problems)}`] : []),
			...(keys.length ? [`To take one back, take its line out of ${file}: it counts again at once.`] : []),
			"If someone else may have an agent's key, /swarm revoke <agent> makes it count for nothing here. It takes a computer's name too, or a key. It asks you first.",
		];
		pi.appendEntry(ENTRY, { title: `revoked keys · ${file}`, text: text.join("\n\n") });
	};

	return {
		/** /swarm revoke: what is revoked, or, for an agent, a computer or a key, whether to revoke that too. */
		async revoke(who: string, ctx: ExtensionContext): Promise<void> {
			if (!canAsk(ctx, "/swarm revoke")) return;
			try {
				if (!who) return showRevoked();
				const said = who.replace(/^@/, "").toLowerCase();
				const registry = registryNow();
				const { revoked } = registry;
				const owners = new Owners(registry, env);
				const m = owners.meant(said);
				if (!m) {
					const why = AUTHORS.has(said)
						? noKey(said)
						: `no agent and no computer here is called ${said}. It takes an agent's name, that of a computer in your hosts file, or a key of 64 hex digits`;
					return ctx.ui.notify(`Nothing is revoked: ${why}.`, "warning");
				}
				const had = revoked.of(m.pubkey);
				if (had) return ctx.ui.notify(`${capital(owners.called(m))} is revoked already${onDay(had.at)}.`, "info");
				const whole = m.name || m.sys ? "" : `\n${m.pubkey}\nNo agent and no computer known here has it.`;
				if (!(await asked(ctx, `Revoke ${owners.called(m)}?${whole}\n\n${follows(m, owners)}`, "Yes, revoke it")))
					return;
				const { pubkey, ...of } = m;
				revoked.add(pubkey, of);
				run()?.revoked?.look();
				ctx.ui.notify(
					`${capital(owners.called(m))} is revoked: nothing that is signed with it counts on this computer.${m.name && owners.own(m.name) === pubkey ? ` /swarm new-key ${m.name} makes a new one.` : ""}`,
					"info",
				);
			} catch (err) {
				ctx.ui.notify(`Could not revoke it: ${(err as Error).message}`, "error");
			}
		},

		/** /swarm new-key: whether to give an agent of this computer, or the user, a new key. */
		async newKey(who: string, ctx: ExtensionContext): Promise<void> {
			if (!canAsk(ctx, "/swarm new-key")) return;
			const id = who.replace(/^@/, "").toLowerCase();
			try {
				if (!id)
					return ctx.ui.notify(
						"Usage: /swarm new-key <agent> gives an agent of this computer a new key, and /swarm new-key user gives you one, which is this computer's too. It asks you first.",
						"info",
					);
				const registry = registryNow();
				const owners = new Owners(registry, env);
				const had = owners.own(id);
				if (!had)
					return ctx.ui.notify(
						owners.isFar(id)
							? `@${id} is an agent of another computer: its user gives it a new key there.`
							: `There is no key to change: ${noKey(id)}.`,
						"warning",
					);
				/** Whether it may have one now: asked again after the answer, since a run may have started meanwhile. */
				const busy = () => {
					const runs = runsWith(id, run(), registry);
					if (runs.length) ctx.ui.notify(busyText(id, runs), "warning");
					return runs.length > 0;
				};
				if (busy()) return;
				const gone = registry.revoked.of(had);
				const others = owners.computers().map((c) => c.sys);
				const known = gone
					? `The old one was revoked${onDay(gone.at)}, so nothing shows the others that the new one is of the same agent: they will not know it. Its SOUL.md, memory.md and mailbox stay as they are.`
					: `The old key signs that the new one is its agent's too, and is gone then. So the agents that know ${id === USER ? "you" : "it"} still do, and whois tells them that the key changed, and when.\n\nIf someone else may have the old key, answer no, and revoke it first: /swarm revoke ${id}. They could sign the same for a key of theirs.`;
				const computers =
					id === USER
						? `\n\nIt is this computer's key too, and no other computer accepts a new one by itself${others.length ? `. ${others.join(", ")} will not connect until their users change your entry: you are shown what to send them` : ""}.`
						: "";
				const question = `Give ${id === USER ? "yourself" : `@${id}`} a new key?\n\n${known}${computers}`;
				if (!(await asked(ctx, question, "Yes, make a new key")) || busy()) return;
				const { was, pubkey } = giveKey(id, env);
				if (id === USER) pi.appendEntry(ENTRY, { title: "your new key", text: tellOthers(was, pubkey, others) });
				else ctx.ui.notify(`@${id} has a new key.${gone ? "" : " The agents that knew it know it still."}`, "info");
			} catch (err) {
				ctx.ui.notify(`Could not give ${id} a new key: ${(err as Error).message}`, "error");
			}
		},
	};
}
