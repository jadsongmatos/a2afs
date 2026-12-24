// Who another computer is and what its agents are called here: the hosts file only the user writes
// (remote/hosts.ts), the names of other computers' agents (remote/names.ts), the addresses to dial
// (remote/resolve.ts), and what the registry keeps and answers (registry.ts, ndbinfo.ts).
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memberCard } from "../src/card.ts";
import { attrValue, parseNdb } from "../src/ndb.ts";
import { inherited } from "../src/ndbinfo.ts";
import { Registry } from "../src/registry.ts";
import { hostsPath, offers, parseHosts, readHosts } from "../src/remote/hosts.ts";
import { Names } from "../src/remote/names.ts";
import { dialsOf } from "../src/remote/resolve.ts";

const dirs: string[] = [];
const agentDir = () => {
	const d = mkdtempSync(join(tmpdir(), "swarm-remote-names-"));
	dirs.push(d);
	mkdirSync(join(d, "ndb"));
	return d;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const A = "a1".repeat(32);
const B = "b2".repeat(32);
const C = "c3".repeat(32);

const card = (id: string, addr = "unix!/tmp/x/swarm") => ({
	id,
	card: { ...memberCard({ id, role: "worker", brief: `brief of ${id}` }, { version: "0.1.0", addr }), pubkey: A },
});

describe("the hosts file", () => {
	it("says which computers the user accepts, where they are and what they may use", () => {
		const h = parseHosts(
			`# my computers\nlisten=tcp!127.0.0.1!5640\n\nsys=lab pubkey=${A.toUpperCase()} addr=tcp!lab.example.org!5640 addr=tcp!10.0.0.5!5640\n\toffer=verifier offer=worker-1\n\nsys=home pubkey=${B} offer=*\n\ndom=lab.example.org ip=10.0.0.9\n`,
		);
		expect(h.problems).toEqual([]);
		expect(h.listen).toBe("tcp!127.0.0.1!5640");
		expect(h.hosts).toEqual([
			{
				sys: "lab",
				pubkey: A,
				addrs: ["tcp!lab.example.org!5640", "tcp!10.0.0.5!5640"],
				offer: ["verifier", "worker-1"],
			},
			{ sys: "home", pubkey: B, addrs: [], offer: ["*"] },
		]);
		const [lab, home] = h.hosts;
		expect([offers(lab!, { id: "verifier" }), offers(lab!, { id: "worker-2" })]).toEqual([true, false]);
		// The coordinator is the user's own session: * does not mean it, and naming it does.
		expect([offers(home!, { id: "worker-2" }), offers(home!, { id: "coordinator" })]).toEqual([true, false]);
		expect(offers({ offer: ["*", "coordinator"] }, { id: "coordinator" })).toBe(true);
		// So is whoever Pi is open as, in a run without a coordinator.
		expect([offers(home!, { id: "default", session: true }), offers(home!, { id: "default" })]).toEqual([false, false]);
		expect(offers(home!, { id: "worker-1", session: true })).toBe(false);
		expect(offers({ offer: ["worker-1"] }, { id: "worker-1", session: true })).toBe(true);
		expect(offers({ offer: [] }, { id: "worker-1" })).toBe(false);
	});

	it.each([
		["listen=tcp!*!5640", /one IP address of this computer/],
		["listen=tcp!0.0.0.0!5640", /one IP address of this computer/],
		["listen=tcp!::!5640", /one IP address of this computer/],
		// "Every address" has more spellings, which would open the port on every network.
		["listen=tcp!0::0!5640", /one IP address of this computer/],
		["listen=tcp!0:0:0:0:0:0:0:0!5640", /one IP address of this computer/],
		["listen=tcp!::0.0.0.0!5640", /one IP address of this computer/],
		["listen=tcp!::ffff:0.0.0.0!5640", /one IP address of this computer/],
		["listen=tcp!::FFFF:0:0!5640", /one IP address of this computer/],
		["listen=tcp!::%eth0!5640", /one IP address of this computer/],
		["listen=tcp!my-laptop!5640", /one IP address of this computer/],
		["listen=unix!/tmp/x", /one IP address of this computer/],
		[`listen=tcp!127.0.0.1!1 pubkey=${B}`, /an entry of its own/],
	])("listens nowhere with %s", (line, why) => {
		const h = parseHosts(`${line}\n`);
		expect(h.listen).toBeUndefined();
		expect(h.hosts).toEqual([]);
		expect(h.problems.join()).toMatch(why);
	});

	it.each(["127.0.0.1", "192.168.1.5", "::1", "fe80::1%eth0", "2001:db8::ffff:0:0", "::ffff:192.168.1.5"])(
		"listens at the one address %s",
		(ip) => {
			expect(parseHosts(`listen=tcp!${ip}!5640\n`)).toMatchObject({ listen: `tcp!${ip}!5640`, problems: [] });
		},
	);

	it.each([
		[`pubkey=${B}`, /needs sys=/],
		[`sys=Lab pubkey=${B}`, /needs sys=/],
		[`sys=a-name-that-is-too-long pubkey=${B}`, /needs sys=/],
		["sys=lab pubkey=b2b2", /64 hex digits/],
		["sys=lab offer=*", /has no pubkey=/],
		[`sys=me pubkey=${A}`, /this computer's own key/],
		[`sys=lab pubkey=${B} addr=lab.example.org`, /must be tcp!<name or ip>!<port>/],
		[`sys=lab pubkey=${B} addr=unix!/tmp/x`, /must be tcp!<name or ip>!<port>/],
		[`sys=lab pubkey=${B} offer=Every`, /must be \* or an agent's name/],
	])("does not accept a computer given as %s", (line, why) => {
		const h = parseHosts(`${line}\n`, A);
		expect(h.hosts).toEqual([]);
		expect(h.problems.join()).toMatch(why);
	});

	it("uses only the first entry of a name or a key, and says a last line without its line break is not read", () => {
		const h = parseHosts(`sys=lab pubkey=${B}\n\nsys=lab pubkey=${C}\n\nsys=lab2 pubkey=${B}\n\nsys=late pubkey=${C}`);
		expect(h.hosts.map((x) => [x.sys, x.pubkey])).toEqual([["lab", B]]);
		expect(h.problems).toHaveLength(3);
		expect(h.problems[0]).toMatch(/no line break/);
	});

	it("is not used at all when another user could write it, or when there is none", () => {
		const d = agentDir();
		const file = hostsPath(d);
		expect(readHosts(file)).toBeUndefined();
		writeFileSync(file, `sys=lab pubkey=${B}\n`);
		chmodSync(file, 0o664);
		expect(readHosts(file)).toMatchObject({
			hosts: [],
			problems: [expect.stringMatching(/another user could write it/)],
		});
		chmodSync(file, 0o644);
		expect(readHosts(file)?.hosts).toHaveLength(1);
	});
});

describe("the names other computers' agents have here", () => {
	/** Names over the agents this host has of its own. */
	const names = (own: string[], file = join(agentDir(), "ndb", "names")) => new Names(file, (n) => own.includes(n));

	it("keeps the agent's own name while it is free, and adds the computer's name when it is not", () => {
		const n = names(["worker-1", "user", "coordinator"]);
		expect(n.nameOf("lab", "tester", A)).toBe("tester");
		expect(n.nameOf("lab", "worker-1", B)).toBe("worker-1-lab");
		// Another computer's tester is another key: the name is taken.
		expect(n.nameOf("home", "tester", C)).toBe("tester-home");
		expect(n.nameOf("lab", "coordinator", "d4".repeat(32))).toBe("coordinator-lab");
		// One computer whose agent changed its key: the old name stays the old key's.
		expect(n.nameOf("lab", "worker-1", "e5".repeat(32))).toBe("worker-1-lab-2");
		expect(n.nameOf("lab", "worker-1", B)).toBe("worker-1-lab");
	});

	it("gives a key its name again in a later session, and a new one only when this host takes that name", () => {
		const own: string[] = [];
		const file = join(agentDir(), "ndb", "names");
		expect(names(own, file).nameOf("lab", "tester", A)).toBe("tester");
		expect(names(own, file).nameOf("home", "tester", B)).toBe("tester-home");
		expect(names(own, file).nameOf("lab", "tester", A)).toBe("tester");
		own.push("tester");
		expect(names(own, file).nameOf("lab", "tester", A)).toBe("tester-lab");
		expect(names([], file).nameOf("lab", "tester", A)).toBe("tester-lab");
		expect(readFileSync(file, "utf8")).toContain(`name=tester-lab agent=tester sys=lab pubkey=${A}\n`);
		// Its user calls the computer something else now: the agent keeps its name, and the file says where it is.
		expect(names([], file).nameOf("attic", "tester", A)).toBe("tester-lab");
		expect(readFileSync(file, "utf8")).toContain(`name=tester-lab agent=tester sys=attic pubkey=${A}\n`);
	});

	it("cuts a long name so that the result is still an agent's name", () => {
		const long = "a-very-long-name-for-an-agent-32";
		expect(long).toHaveLength(32);
		const n = names([long]);
		expect(n.nameOf("lab", long, A)).toBe("a-very-long-name-for-an-agen-lab");
		expect(n.nameOf("lab", long, B)).toBe("a-very-long-name-for-an-ag-lab-2");
		expect(n.nameOf("office", "a-very-long-name-for-an-a-ent-32", C)).toBe("a-very-long-name-for-an-a-ent-32");
		expect(() => n.nameOf("lab", "../../etc", "f6".repeat(32))).toThrow(/not an agent's name/);
		expect(() => n.nameOf("lab", "Worker", "f6".repeat(32))).toThrow(/not an agent's name/);
	});

	it("takes this host's own names from its agents' folders, its kept cards and the names every host has", () => {
		const d = agentDir();
		mkdirSync(join(d, "agents", "worker-1"), { recursive: true });
		const registry = Registry.forAgentDir(d);
		registry.ensure();
		writeFileSync(registry.local, "agent=kept name=kept\n\tdescription=x\n");
		const n = Names.forHost(registry, { PI_CODING_AGENT_DIR: d });
		expect(n.nameOf("lab", "worker-1", A)).toBe("worker-1-lab");
		expect(n.nameOf("lab", "kept", B)).toBe("kept-lab");
		expect(n.nameOf("lab", "monitor", C)).toBe("monitor-lab");
		expect(n.nameOf("lab", "other", "d4".repeat(32))).toBe("other");
	});
});

describe("where to dial another computer", () => {
	const ndb = parseNdb("dom=lab.example.org ip=10.0.0.9 ip=10.0.0.8\n\nsys=attic ip=10.0.0.7\n");
	const never = async (name: string): Promise<string[]> => {
		throw new Error(`asked the DNS for ${name}`);
	};

	it("takes an IP address as it is, then ndb's word, and only then asks the DNS", async () => {
		expect(await dialsOf("tcp!127.0.0.1!5640", ndb, never)).toEqual(["tcp!127.0.0.1!5640"]);
		expect(await dialsOf("tcp!::1!5640", ndb, never)).toEqual(["tcp!::1!5640"]);
		expect(await dialsOf("tcp!lab.example.org!5640", ndb, never)).toEqual(["tcp!10.0.0.9!5640", "tcp!10.0.0.8!5640"]);
		expect(await dialsOf("tcp!attic!5640", ndb, never)).toEqual(["tcp!10.0.0.7!5640"]);
		const asked: string[] = [];
		const dns = async (name: string) => {
			asked.push(name);
			return ["192.0.2.1", "192.0.2.1", "not an address", "2001:db8::1"];
		};
		expect(await dialsOf("tcp!far.example.org!5640", ndb, dns)).toEqual(["tcp!192.0.2.1!5640", "tcp!2001:db8::1!5640"]);
		expect(asked).toEqual(["far.example.org"]);
	});

	it("says why there is no address", async () => {
		await expect(dialsOf("tcp!far.example.org!5640", ndb, never)).rejects.toThrow(
			/no address for far.example.org: ndb has no ip= for it, and the DNS says asked/,
		);
		await expect(dialsOf("tcp!far.example.org!5640", ndb, async () => [])).rejects.toThrow("no address for far");
	});
});

describe("what ndb says of this computer", () => {
	const ndb = parseNdb(
		[
			"ipnet=campus ip=10.0.0.0 ipmask=255.0.0.0\n\ta2a=campus-desk dns=10.0.0.1\n",
			"ipnet=office ip=10.1.2.0 ipmask=/120\n\ta2a=office-desk\n",
			"ipnet=garage ip=10.1.3.0 ipmask=/24\n\ta2a=garage-desk\n",
			"sys=laptop ip=10.1.2.7\n\ta2a=tester\n",
			"ip=10.1.2.8\n\tdns=10.1.2.1\n",
			"ipnet=old ip=192.168.4.0\n\ta2a=old-desk\n",
			"ipnet=six ip=2001:db8:: ipmask=/32\n\ta2a=six-desk\n",
		].join("\n"),
	);
	const at = (...ips: string[]) => ({ names: ["me"], ips });

	it("takes its own entry's word first, and then the smallest network's", () => {
		expect(inherited(ndb, at("10.1.2.7"), "a2a")).toBe("tester");
		expect(inherited(ndb, { names: ["laptop"], ips: [] }, "a2a")).toBe("tester");
		expect(inherited(ndb, at("10.1.2.8"), "a2a")).toBe("office-desk");
		expect(inherited(ndb, at("10.1.2.8"), "dns")).toBe("10.1.2.1");
		expect(inherited(ndb, at("10.1.3.4"), "a2a")).toBe("garage-desk");
		expect(inherited(ndb, at("10.9.9.9"), "a2a")).toBe("campus-desk");
		expect(inherited(ndb, at("192.168.4.4"), "a2a")).toBe("old-desk");
		expect(inherited(ndb, at("2001:db8::7"), "a2a")).toBe("six-desk");
		expect(inherited(ndb, at("172.16.0.1", "10.1.3.4"), "a2a")).toBe("garage-desk");
		expect(inherited(ndb, at("172.16.0.1"), "a2a")).toBeUndefined();
		expect(inherited(ndb, at("10.1.2.7"), "ntp")).toBeUndefined();
	});

	it("answers a2a!$a2a with the entry agent here, wherever it is up", async () => {
		const d = agentDir();
		const registry = new Registry(join(d, "ndb"), () => at("10.1.2.8"));
		registry.ensure();
		await registry.register("run-a", [card("tester", "unix!/tmp/run-a/swarm")]);
		expect(() => registry.resolve("a2a!$a2a")).toThrow(/no \$a2a here: say a2a=<agent>/);
		writeFileSync(registry.local, "ipnet=office ip=10.1.2.0 ipmask=/24\n\ta2a=tester\n");
		expect(registry.resolve("a2a!$a2a")).toEqual(["unix!/tmp/run-a/swarm tester"]);
		await registry.unregister("run-a");
		expect(() => registry.resolve("a2a!$a2a")).toThrow("tester: no such agent is up");
	});
});

describe("the registry, with the agents of other computers", () => {
	it("lists them with an address here and the other computer's name, and takes only that computer's out", async () => {
		const registry = Registry.forAgentDir(agentDir());
		await registry.register("run-a", [card("worker-1", "unix!/tmp/run-a/swarm")]);
		await registry.publish("lab", [card("tester", "unix!/tmp/lab/swarm"), card("worker-1-lab", "unix!/tmp/lab/swarm")]);
		await registry.publish("home", [card("tester-home", "unix!/tmp/home/swarm")]);
		expect(registry.resolve("a2a!tester")).toEqual(["unix!/tmp/lab/swarm tester"]);
		expect(registry.resolve("!sys=lab")).toEqual([
			"agent=tester addr=unix!/tmp/lab/swarm tenant=tester",
			"agent=worker-1-lab addr=unix!/tmp/lab/swarm tenant=worker-1-lab",
		]);
		await registry.publish("lab", []);
		expect(registry.entries().map((e) => attrValue(e, "agent"))).toEqual(["worker-1", "tester-home"]);
	});

	it("gives a name to this host's own agent at once, whoever had it", async () => {
		const registry = Registry.forAgentDir(agentDir());
		await registry.publish("lab", [card("tester", "unix!/tmp/lab/swarm")]);
		await registry.register("run-a", [card("tester", "unix!/tmp/run-a/swarm")]);
		expect(registry.resolve("a2a!tester")).toEqual(["unix!/tmp/run-a/swarm tester"]);
		// The other computer's side, which has not looked again yet, does not bring the old name back.
		await registry.publish("lab", [card("tester", "unix!/tmp/lab/swarm")]);
		expect(registry.resolve("a2a!tester")).toEqual(["unix!/tmp/run-a/swarm tester"]);
	});

	it("lets one running process at a time take on a job for the host, and never lists the job as an agent", async () => {
		const registry = Registry.forAgentDir(agentDir());
		registry.ensure();
		expect(registry.holder("remote")).toBeUndefined();
		writeFileSync(registry.presence, `remote=yes pid=${spawnSync(process.execPath, ["-e", ""]).pid}\n`);
		// Whoever had it is gone.
		expect(registry.holder("remote")).toBeUndefined();
		expect(await registry.claim("remote")).toBe(process.pid);
		expect(registry.holder("remote")).toBe(process.pid);
		expect(registry.entries()).toEqual([]);
		expect(() => registry.resolve(`!pid=${process.pid}`)).toThrow(/no agent has/);
		await registry.release("remote");
		expect(registry.holder("remote")).toBeUndefined();
		// Another process that runs keeps it: the test's own parent.
		writeFileSync(registry.presence, `remote=yes pid=${process.ppid}\n`);
		const before = statSync(registry.presence, { bigint: true }).mtimeNs;
		expect(await registry.claim("remote")).toBe(process.ppid);
		await registry.release("remote");
		expect(registry.holder("remote")).toBe(process.ppid);
		expect(before).toBeGreaterThan(0n);
	});

	it("is read the same by plan9port's ndbquery", async () => {
		const ndbquery = join(process.env.PLAN9 ?? "/usr/local/plan9", "bin", "ndbquery");
		if (!existsSync(ndbquery)) return;
		const registry = Registry.forAgentDir(agentDir());
		await registry.publish("lab", [card("tester", "unix!/tmp/lab/swarm")]);
		const q = (...args: string[]) =>
			execFileSync(ndbquery, ["-f", registry.root, ...args], { encoding: "utf8" }).trim();
		expect(q("agent", "tester", "addr")).toBe("unix!/tmp/lab/swarm");
		expect(q("sys", "lab", "agent")).toBe("tester");
	});
});
