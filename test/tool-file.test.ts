import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { createEditTool, createLsTool, createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isLenient, placesOf, toolFile } from "../src/tool-file.ts";

const IDEOGRAPHIC = "\u3000";
const NARROW = "\u202F";
const CURLY = "\u2019";
const nfd = (s: string) => s.normalize("NFD");

let cwd: string;
beforeEach(() => {
	cwd = realpathSync(mkdtempSync(join(tmpdir(), "swarm-tool-")));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

/** Each file holds its own path, so what a tool shows says which file it is. */
const put = (...names: string[]) => {
	for (const name of names) {
		mkdirSync(dirname(join(cwd, name)), { recursive: true });
		writeFileSync(join(cwd, name), name);
	}
};
const said = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("");
const url = (name: string) => pathToFileURL(join(cwd, name)).href;

// What the installed Pi's own tools do, whatever its version: the guards must judge the file that they use.
describe("the file that Pi's own tools use", () => {
	it.each([
		["a plain path", "src/a.py"],
		["an absolute path", "ABS/a.py"],
		["a leading @", "@types/global.d.ts"],
		["an @ before an absolute path", "@ABS/a.py"],
		["an @ before the folder above", "@../up.txt"],
		["a wide space", `memo${IDEOGRAPHIC}b.md`],
		["a wide space in a folder", `the${IDEOGRAPHIC}folder/b.md`],
		["a time in the name of a screenshot", "Shot 9.41 PM.png"],
		["accents", "ação.txt"],
		["an apostrophe", "copo d'água.txt"],
		["a URL", "URL/a b.txt"],
		["a URL with a wide space", `URL/a${IDEOGRAPHIC}b.txt`],
	])("write: %s", async (_, given) => {
		const box = join(cwd, "box");
		mkdirSync(box);
		const path = given.startsWith("URL/") ? pathToFileURL(join(box, given.slice(4))).href : given.replace("ABS", box);
		const { abs, refused } = toolFile("write", path, box)!;
		expect(refused).toBeUndefined();
		await createWriteTool(box).execute("1", { path, content: "it" });
		const made = readdirSync(cwd, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
		expect(made.map((e) => join(e.parentPath, e.name))).toEqual([abs]);
	});

	it.each<[string, string, string[]]>([
		["as written", "a.txt", ["a.txt"]],
		["with a leading @, where both are there", "@types/a.d.ts", ["@types/a.d.ts", "types/a.d.ts"]],
		["with a wide space, where both are there", `a${IDEOGRAPHIC}b.md`, [`a${IDEOGRAPHIC}b.md`, "a b.md"]],
		["with a wide space for a plain one", `a${IDEOGRAPHIC}b.md`, ["a b.md"]],
		["with a plain space for a narrow one", "Shot 9.41 PM.png.txt", [`Shot 9.41${NARROW}PM.png.txt`]],
		["with accents that the disk has apart", "ação.txt", [nfd("ação.txt")]],
		["with accents, where both are there", "ação.txt", ["ação.txt", nfd("ação.txt")]],
		["with a straight apostrophe for a curly one", "d'or.txt", [`d${CURLY}or.txt`]],
		["with both", "l'été.txt", [nfd(`l${CURLY}été.txt`)]],
		["with a wide space and the rest", `l'été${IDEOGRAPHIC}9 PM.txt`, [nfd(`l${CURLY}été 9 PM.txt`)]],
		["in a folder that has it", `the${IDEOGRAPHIC}folder/d'or.txt`, [`the${IDEOGRAPHIC}folder/d${CURLY}or.txt`]],
	])("read, edit and ls: a name %s", async (_, given, names) => {
		put(...names);
		for (const path of [given, join(cwd, given), url(given)]) {
			const name = relative(cwd, toolFile("read", path, cwd)!.abs);
			const read = await createReadTool(cwd)
				.execute("1", { path })
				.then(said, (err: Error) => err.message);
			if (names.includes(name)) expect(read, path).toBe(name);
			else expect(read, path).toMatch(/not found|ENOENT|no such file/i);
			// `edit` and `ls` look for it as `read` does, or, in an older Pi, only as written.
			const edited = relative(cwd, toolFile("edit", path, cwd)!.abs);
			const edit = createEditTool(cwd).execute("1", { path, edits: [{ oldText: edited, newText: `${edited}!` }] });
			await edit.catch(() => {});
			const changed = names.filter((n) => readFileSync(join(cwd, n), "utf8") !== n);
			expect(changed, path).toEqual(names.includes(edited) ? [edited] : []);
			put(...names);
			// The folder that it is in, listed: nothing, where the Pi finds none.
			const folder = toolFile("ls", dirname(path), cwd)!.abs;
			const listed = await createLsTool(cwd)
				.execute("1", { path: dirname(path) })
				.then(said, () => "");
			const there = existsSync(folder) ? readdirSync(folder, { withFileTypes: true }) : [];
			expect(listed.split("\n").filter(Boolean).sort(), path).toEqual(
				there.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort(),
			);
		}
	});
});

describe("toolFile", () => {
	it("stops at the first place where something is, a link to nothing among them, and else says the first", () => {
		const path = `a${IDEOGRAPHIC}b.md`;
		const [wide, spaced] = [join(cwd, path), join(cwd, "a b.md")];
		const asked: string[] = [];
		const ask = (abs: string) => {
			asked.push(abs);
			return undefined;
		};
		expect(toolFile("read", path, cwd, ask, false)).toEqual({ path, abs: wide });
		expect(asked).toEqual([wide, spaced]);
		put("a b.md");
		expect(toolFile("edit", path, cwd, ask, false)).toEqual({ path, abs: spaced });
		expect(toolFile("write", path, cwd, ask, false)).toEqual({ path, abs: wide });
		symlinkSync(join(cwd, "nothing"), wide);
		asked.length = 0;
		expect(toolFile("read", path, cwd, ask, false)).toEqual({ path, abs: wide });
		expect(asked).toEqual([wide]);
	});

	it("asks why a place is refused before the disk is asked about it, and goes no further", () => {
		const path = "it's.txt";
		put(`it${CURLY}s.txt`);
		const curly = join(cwd, `it${CURLY}s.txt`);
		const secret = (abs: string) => (abs === curly ? "It is another's." : undefined);
		expect(toolFile("read", path, cwd, secret, false)).toEqual({ path, abs: curly, refused: "It is another's." });
		// `write` makes the file as written, so what another spelling names is not in question.
		expect(toolFile("write", path, cwd, secret, false)).toEqual({ path, abs: join(cwd, path) });
		const never = () => "No.";
		expect(toolFile("ls", "/none/such", cwd, never, false)).toEqual({
			path: "/none/such",
			abs: "/none/such",
			refused: "No.",
		});
	});

	it("is for Pi's file tools, and for a path", () => {
		for (const tool of ["bash", "swarm_plan", "mount"]) expect(toolFile(tool, "a.txt", cwd)).toBeUndefined();
		for (const path of [undefined, 3, ["a.txt"]]) expect(toolFile("read", path, cwd)).toBeUndefined();
		for (const tool of ["read", "write", "edit", "grep", "find", "ls"])
			expect(toolFile(tool, "~/a.txt", cwd)?.abs).toBe(join(homedir(), "a.txt"));
	});

	it("knows the rule of the Pi's of before 1.11, which took an @ and wide spaces out", () => {
		for (const old of ["0.74.2", "1.0.0", "1.9.1", "1.10.0"]) expect(isLenient(old), old).toBe(true);
		for (const now of ["1.11.0", "1.11.0-beta.1", "1.12.0", "2.0.0"]) expect(isLenient(now), now).toBe(false);
		for (const tool of ["write", "edit", "ls", "grep", "find"]) {
			expect(placesOf(tool, `@a${IDEOGRAPHIC}b's.md`, "/w", true), tool).toEqual(["/w/a b's.md"]);
			expect(placesOf(tool, `@/x/@y`, "/w", true), tool).toEqual(["/x/@y"]);
			expect(placesOf(tool, "@~/x", "/w", true), tool).toEqual([join(homedir(), "x")]);
		}
		expect(placesOf("read", "@it's 9 PM.é", "/w", true)).toEqual([
			"/w/it's 9 PM.é",
			`/w/it's 9${NARROW}PM.é`,
			nfd("/w/it's 9 PM.é"),
			`/w/it${CURLY}s 9 PM.é`,
			nfd(`/w/it${CURLY}s 9 PM.é`),
		]);
		expect(placesOf("write", "@~/x", "/w", false)).toEqual(["/w/@~/x"]);
	});
});
