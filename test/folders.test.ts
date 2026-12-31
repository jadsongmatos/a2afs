import {
	chmodSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { boundToRun, collectFolder, folderFiles, folderState, wholeOf } from "../src/controller/folders.ts";

const dir = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `swarm-${name}-`)));

/** A member folder with notes/a.txt and b.txt, and a project folder to collect into. */
function setup() {
	const from = dir("member");
	mkdirSync(join(from, "notes"));
	writeFileSync(join(from, "notes", "a.txt"), "a\n");
	writeFileSync(join(from, "b.txt"), "b\n");
	const root = dir("project");
	return { from, root, to: join(root, "swarm-output", "run", "worker-1") };
}

describe("paths that hold only while a member's files are in the run's folder", () => {
	const PROJECT = "/home/u/vendas (2026)";
	/** Where such a path is found in a file with this text, at `path` in a member's folder. */
	const found = (text: string, path = "report.py", project = PROJECT) => {
		const from = dir("bound");
		mkdirSync(dirname(join(from, path)), { recursive: true });
		writeFileSync(join(from, path), text);
		return boundToRun(from, folderFiles(from).keys(), project);
	};

	it.each([
		// As a small model wrote it. It ran in its folder and in the verifier's, and nowhere else.
		"p = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', '..', '..', 'sales.csv')",
		'open("../../../../../sales.csv")',
		'const p = path.join(\n\t__dirname,\n\t"..",\n\t"..",\n\t"..",\n\t"..",\n\t"..",\n\t"sales.csv");',
		'p = Path(__file__).resolve().parents[5] / "sales.csv"',
		'p = Path(__file__).parent.parent.parent.parent.parent.parent / "sales.csv"',
		"d = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(__file__))))))",
		'open("/home/u/vendas (2026)/sales.csv")',
		"cd /home/u/vendas (2026) && python3 report.py",
		'open(root + "/.pi/swarms/r1/folders/worker-1/table.csv")',
	])("finds %s", (line) => {
		const first = line.split("\n").findIndex((l) => l.includes(".."));
		expect(found(`import os\n${line}\n`)).toEqual([`report.py:${2 + Math.max(first, 0)}`]);
	});

	it.each([
		'open("sales.csv")',
		'open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "sales.csv"))',
		// Up to the run's folder and no further, which is no way to the project: its author sees that it fails.
		'open("../../../../sales.csv")',
		'p = Path(__file__).parent.parent.parent.parent.parent / "sales.csv"',
		"p = Path(__file__).parents[4]",
		"d = os.path.dirname(os.path.dirname(__file__))",
		'expect(normalize("../../a")).toBe("../../a")',
		"Loading.............. done",
		"const all = [...a, ...b, ...c, ...d, ...e, ...f]; for i in 0..1 { 2..3; 4..5; 6..7; 8..9 }",
		'open("/home/u/vendas (2026)-old/sales.csv")',
		'open("/home/u/vendas (2026).csv")',
		'open("/srv/home/u/vendas (2026)/sales.csv")',
		'open("/home/u/vendas 20265/sales.csv")',
	])("does not find %s", (line) => {
		expect(found(`import os\n${line}\n`)).toEqual([]);
	});

	it("takes a way up within the member's own folder for what it is", () => {
		const up = (n: number) => `import x from "${"../".repeat(n)}lib/x.ts";\n`;
		expect(found(up(5), "a/b/c/d/e/f.ts")).toEqual([]);
		expect(found(up(6), "a/b/c/d/e/f.ts")).toEqual(["a/b/c/d/e/f.ts:1"]);
		expect(found(up(5), "a/f.ts")).toEqual(["a/f.ts:1"]);
	});

	it("leaves out data, and a project that is the top of the disk", () => {
		const line = 'open("/home/u/vendas (2026)/sales.csv")\n';
		expect(found(`${line}\0`)).toEqual([]);
		expect(found(line + "x".repeat(1 << 20))).toEqual([]);
		expect(found("a = b / c\nopen('/ sales.csv')\n", "report.py", "/")).toEqual([]);
		expect(found("open('../../../../../sales.csv')\n", "report.py", "/")).toEqual(["report.py:1"]);
	});
});

describe("collecting member folders", () => {
	it("copies every file and keeps what is already there", () => {
		const { from, root, to } = setup();
		mkdirSync(to, { recursive: true });
		writeFileSync(join(to, "b.txt"), "mine\n");
		expect(collectFolder(from, to, root)).toEqual({ copied: [join("notes", "a.txt")], skipped: ["b.txt"], failed: [] });
		expect(readFileSync(join(to, "b.txt"), "utf8")).toBe("mine\n");
	});

	it("never follows a symbolic link in the output tree", () => {
		const { from, root, to } = setup();
		const outside = dir("outside");
		mkdirSync(to, { recursive: true });
		symlinkSync(outside, join(to, "notes"));
		expect(collectFolder(from, to, root)).toEqual({ copied: ["b.txt"], skipped: [join("notes", "a.txt")], failed: [] });
		expect(readdirSync(outside)).toEqual([]);
		// A link where a parent of the output folder goes: nothing is copied.
		const { from: from2, root: root2, to: to2 } = setup();
		symlinkSync(outside, join(root2, "swarm-output"));
		expect(collectFolder(from2, to2, root2)).toEqual({
			copied: [],
			skipped: [join("notes", "a.txt"), "b.txt"].sort(),
			failed: [],
		});
		expect(readdirSync(outside)).toEqual([]);
	});

	it("skips a subfolder whose place holds a file, instead of failing", () => {
		const { from, root, to } = setup();
		mkdirSync(to, { recursive: true });
		writeFileSync(join(to, "notes"), "a file\n");
		expect(collectFolder(from, to, root)).toEqual({ copied: ["b.txt"], skipped: [join("notes", "a.txt")], failed: [] });
		expect(readFileSync(join(to, "notes"), "utf8")).toBe("a file\n");
	});

	it("refuses an output folder outside the project", () => {
		const { from } = setup();
		// Both the project and the place outside it belong to this test.
		const outer = dir("outer");
		const root = join(outer, "project");
		mkdirSync(root);
		expect(() => collectFolder(from, join(outer, "elsewhere"), root)).toThrow(/is not inside/);
		expect(readdirSync(outer)).toEqual(["project"]);
	});

	it.skipIf(process.getuid?.() === 0)("reports a failed copy as a failure, not as a file kept", () => {
		const { from, root, to } = setup();
		mkdirSync(to, { recursive: true });
		chmodSync(to, 0o555);
		try {
			const got = collectFolder(from, to, root);
			expect(got.copied).toEqual([]);
			expect(got.skipped).toEqual([]);
			expect(got.failed).toEqual(
				expect.arrayContaining([
					{ path: "b.txt", error: "EACCES" },
					{ path: join("notes", "a.txt"), error: "EACCES" },
				]),
			);
		} finally {
			chmodSync(to, 0o755);
		}
	});

	it("the whole of the work is in the folder that has every file of all, as they are", () => {
		const { from: one } = setup();
		const two = dir("member");
		const verifier = dir("member");
		const all = [
			["worker-1", one],
			["worker-2", two],
			["verifier", verifier],
		] as const;
		// One alone has all there is, and that says nothing.
		expect(wholeOf(all)).toBeUndefined();
		writeFileSync(join(two, "c.txt"), "c\n");
		expect(wholeOf(all)).toBeUndefined();
		for (const d of [one, two]) cpSync(d, verifier, { recursive: true });
		expect(wholeOf(all)).toBe("verifier");
		// Files that tools generate are no one's work, and what it made itself is in no one's way.
		mkdirSync(join(two, "__pycache__"));
		writeFileSync(join(two, "__pycache__", "c.pyc"), "x");
		writeFileSync(join(verifier, "check.py"), "y");
		expect(wholeOf(all)).toBe("verifier");
		// Another version of a file is not the work as it is.
		writeFileSync(join(two, "c.txt"), "c, later\n");
		expect(wholeOf(all)).toBeUndefined();
	});

	it("the folders' state changes with any edit", () => {
		const { from } = setup();
		const before = folderState([from]);
		expect(folderState([from])).toBe(before);
		writeFileSync(join(from, "b.txt"), "b2\n");
		expect(folderState([from])).not.toBe(before);
	});

	it("a file's fingerprint includes whether it is executable", () => {
		const { from } = setup();
		const other = mkdtempSync(join(tmpdir(), "swarm-mode-"));
		writeFileSync(join(from, "run.sh"), "echo hi\n", { mode: 0o644 });
		writeFileSync(join(other, "run.sh"), "echo hi\n", { mode: 0o755 });
		chmodSync(join(from, "run.sh"), 0o644);
		chmodSync(join(other, "run.sh"), 0o755);
		// The same bytes, one executable: not the same file.
		expect(folderFiles(from).get("run.sh")).not.toBe(folderFiles(other).get("run.sh"));
		expect(folderFiles(other).get("run.sh")).toMatch(/\+x111$/);
		// Executable by group and others but not its owner (0655): not the same as 0755 either.
		chmodSync(join(from, "run.sh"), 0o655);
		expect(folderFiles(from).get("run.sh")).toMatch(/\+x011$/);
		expect(folderFiles(from).get("run.sh")).not.toBe(folderFiles(other).get("run.sh"));
		chmodSync(join(from, "run.sh"), 0o644);
		// A chmod changes the folder's state; read and write bits alone do not matter.
		const before = folderState([from]);
		chmodSync(join(from, "run.sh"), 0o600);
		expect(folderState([from])).toBe(before);
		chmodSync(join(from, "run.sh"), 0o755);
		const exec = folderState([from]);
		expect(exec).not.toBe(before);
		// A chmod that takes the owner's execute bit away (after a sign-off, say) changes it too.
		chmodSync(join(from, "run.sh"), 0o655);
		expect(folderState([from])).not.toBe(exec);
	});
});
