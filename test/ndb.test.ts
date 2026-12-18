import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	attrValue,
	attrValues,
	type Entry,
	findAttr,
	formatEntry,
	formatNdb,
	formatValue,
	Ndb,
	parseNdb,
} from "../src/ndb.ts";

const plan9 = process.env.PLAN9 ?? "/usr/local/plan9";
const ndbquery = join(plan9, "bin", "ndbquery");

const dirs: string[] = [];
const tmp = () => {
	const d = mkdtempSync(join(tmpdir(), "ndb-"));
	dirs.push(d);
	return d;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const flat = (e: Entry) => e.map((l) => l.map((p) => `${p.attr}=${p.val}`).join(" "));

describe("parseNdb", () => {
	it("reads entries, continuation lines, quotes and comments the way libndb does", () => {
		const text = [
			"# a comment before any entry",
			"agent=graficos addr=tcp!127.0.0.1!5642",
			'\tdescription="Desenha gráficos de barras" version=0.1',
			"# a comment at the margin does not end the entry",
			"\tskill=barras inputmode=text/csv inputmode=text/plain # a trailing comment",
			"",
			"agent=pesquisador",
			"\turl=http://h/?a=b empty= hash=#gone",
			"database=",
			"   file=other",
			"",
		].join("\n");
		const entries = parseNdb(text);
		expect(entries.map(flat)).toEqual([
			[
				"agent=graficos addr=tcp!127.0.0.1!5642",
				"description=Desenha gráficos de barras version=0.1",
				"skill=barras inputmode=text/csv inputmode=text/plain",
			],
			["agent=pesquisador", "url=http://h/?a=b empty= hash="],
			["database=", "file=other"],
		]);
		expect(attrValues(entries[0]!, "inputmode")).toEqual(["text/csv", "text/plain"]);
	});

	it("does not read a last line without its newline", () => {
		expect(parseNdb("a=1\nb=2").map(flat)).toEqual([["a=1"]]);
		expect(parseNdb("a=1\n\tb=2\n").map(flat)).toEqual([["a=1", "b=2"]]);
	});

	it("takes a space before = and an attribute without a value", () => {
		expect(parseNdb('a =1 bare c="x y" d="open\n').map(flat)).toEqual([["a=1 bare= c=x y d=open"]]);
	});

	it("tolerates CRLF line ends", () => {
		expect(parseNdb("a=1\r\n\tb=2\r\n").map(flat)).toEqual([["a=1", "b=2"]]);
	});
});

describe("formatEntry", () => {
	it("round-trips through parseNdb", () => {
		const entry: Entry = [
			[{ attr: "agent", val: "graficos" }],
			[
				{ attr: "description", val: "Desenha gráficos" },
				{ attr: "empty", val: "" },
				{ attr: "hash", val: "#1" },
			],
			[],
		];
		const text = formatEntry(entry);
		expect(text).toBe('agent=graficos\n\tdescription="Desenha gráficos" empty= hash="#1"\n');
		expect(parseNdb(text)).toEqual([entry.slice(0, 2)]);
		const two = formatNdb([entry, [[{ attr: "agent", val: "b" }]]]);
		expect(parseNdb(two).map((e) => attrValue(e, "agent"))).toEqual(["graficos", "b"]);
	});

	it("refuses what libndb cannot read back", () => {
		expect(() => formatValue('say "hi"')).toThrow(/double quote/);
		expect(() => formatValue("two\nlines")).toThrow(/line break/);
		expect(() => formatEntry([[{ attr: "has space", val: "x" }]])).toThrow(/attribute/);
		expect(() => formatEntry([[{ attr: "a".repeat(32), val: "x" }]])).toThrow(/attribute/);
		expect(() => formatEntry([[]])).toThrow(/at least one pair/);
	});
});

describe("Ndb", () => {
	const card = [
		"agent=graficos addr=unix!/tmp/s",
		"\tskill=barras inputmode=text/csv outputmode=image/png",
		"\tskill=linhas inputmode=text/tab-separated-values outputmode=image/svg+xml",
		"",
	].join("\n");

	it("follows the database entry, relative to the root's folder, root first", () => {
		const d = tmp();
		writeFileSync(join(d, "root"), "database=\n\tfile=a\n\tfile=b\n\nagent=r\n");
		writeFileSync(join(d, "a"), "agent=a addr=1\n");
		writeFileSync(join(d, "b"), "agent=a addr=2\n");
		const db = new Ndb(join(d, "root"));
		expect(db.files.map((f) => f.path)).toEqual([join(d, "root"), join(d, "a"), join(d, "b")]);
		expect(db.search("agent", "a").map((m) => attrValue(m.entry, "addr"))).toEqual(["1", "2"]);
		expect(db.getValue("agent", "a", "addr")).toBe("1");
		expect(db.getValue("agent", "r", "agent")).toBe("r");
	});

	it("searches the root where the list names it, after another file", () => {
		const d = tmp();
		writeFileSync(join(d, "root"), "database=\n\tfile=a\n\tfile=root\n\nagent=x addr=root\n");
		writeFileSync(join(d, "a"), "agent=x addr=a\n");
		expect(new Ndb(join(d, "root")).getValue("agent", "x", "addr")).toBe("a");
	});

	it("answers by closer binding: the value on the line that matched", () => {
		const e = parseNdb(card)[0]!;
		expect(findAttr(e, 2, "outputmode")).toBe("image/svg+xml");
		expect(findAttr(e, 2, "addr")).toBe("unix!/tmp/s");
		const d = tmp();
		writeFileSync(join(d, "root"), card);
		const db = new Ndb(join(d, "root"));
		expect(db.getValue("skill", "linhas", "inputmode")).toBe("text/tab-separated-values");
		expect(db.getValue("inputmode", "text/csv", "agent")).toBe("graficos");
		expect(db.getValue("inputmode", "text/html", "agent")).toBeUndefined();
	});

	it("sees entries appended later, and a listed file created after it opened", () => {
		const d = tmp();
		writeFileSync(join(d, "root"), "database=\n\tfile=presence\n");
		const db = new Ndb(join(d, "root"));
		expect(db.search("agent", "a")).toEqual([]);
		writeFileSync(join(d, "presence"), "agent=a addr=1\n");
		expect(db.getValue("agent", "a", "addr")).toBe("1");
		appendFileSync(join(d, "presence"), "agent=b addr=2\n\tskill=s");
		expect(db.getValue("agent", "b", "addr")).toBe("2");
		expect(db.getValue("skill", "s", "agent")).toBeUndefined();
		appendFileSync(join(d, "presence"), "\n");
		expect(db.getValue("skill", "s", "agent")).toBe("b");
	});
});

describe.skipIf(!existsSync(ndbquery))("plan9port's ndbquery reads the same database", () => {
	const q = (root: string, ...args: string[]) =>
		execFileSync(ndbquery, ["-f", root, ...args], { encoding: "utf8", env: { ...process.env, PLAN9: plan9 } });

	it("gives the same answers over files written by formatNdb", () => {
		const d = tmp();
		writeFileSync(join(d, "root"), formatNdb([[[{ attr: "database", val: "" }], [{ attr: "file", val: "cards" }]]]));
		const entries: Entry[] = [
			[
				[
					{ attr: "agent", val: "graficos" },
					{ attr: "addr", val: "unix!/tmp/a b/s" },
				],
				[{ attr: "description", val: "Desenha gráficos de barras" }],
				[
					{ attr: "skill", val: "barras" },
					{ attr: "inputmode", val: "text/csv" },
					{ attr: "outputmode", val: "image/png" },
				],
				[
					{ attr: "skill", val: "linhas" },
					{ attr: "inputmode", val: "text/plain" },
					{ attr: "outputmode", val: "image/svg+xml" },
				],
			],
			[
				[
					{ attr: "agent", val: "pesquisador" },
					{ attr: "addr", val: "tcp!127.0.0.1!5640" },
				],
				[{ attr: "inputmode", val: "text/plain" }],
			],
		];
		writeFileSync(join(d, "cards"), formatNdb(entries));
		const db = new Ndb(join(d, "root"));
		const asks: [string, string, string][] = [
			["agent", "graficos", "addr"],
			["agent", "graficos", "description"],
			["skill", "linhas", "outputmode"],
			["inputmode", "text/plain", "agent"],
			["inputmode", "text/csv", "agent"],
			["agent", "pesquisador", "addr"],
		];
		for (const [attr, val, rattr] of asks)
			expect(q(join(d, "root"), attr, val, rattr).trim(), `${attr}=${val} ${rattr}`).toBe(
				db.getValue(attr, val, rattr),
			);
		// Without a returned attribute, ndbquery prints every matching entry, one per line.
		const agents = q(join(d, "root"), "inputmode", "text/plain")
			.trim()
			.split("\n")
			.map((l) => l.split(" ")[0]);
		expect(agents).toEqual(db.search("inputmode", "text/plain").map((m) => `agent=${attrValue(m.entry, "agent")}`));
	});
});
