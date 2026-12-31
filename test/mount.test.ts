// The run's files as a folder (src/mount.ts), on real FUSE mounts where plan9port's 9pfuse and FUSE
// are installed. This process serves the files and mounts them, as Pi does.
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { chmod, readFile, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { find9pfuse, foldersOf, type Mount, mountRun } from "../src/mount.ts";
import { Server } from "../src/ninep/server.ts";
import { Condition, dir, type Node, textFile } from "../src/ninep/tree.ts";
import { FUSE } from "./helpers/fuse.ts";

const run = promisify(execFile);
const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

/** A folder with a run's socket in it, and beside it a project and a home for mounts. */
function place() {
	const root = mkdtempSync(join(tmpdir(), "swarm-mount-"));
	for (const d of ["run", "project", "home"]) mkdirSync(join(root, d));
	return { root, socket: join(root, "run", "user"), project: join(root, "project"), home: join(root, "home") };
}

/** The same, with files served on the socket by this process: `goal`, and `inbox`, whose reads wait. */
async function served() {
	const p = place();
	const posts = new Condition<Uint8Array>();
	const inbox: Node = { ...textFile("/inbox", () => ""), read: (_fid, _offset, _count, signal) => posts.wait(signal) };
	const root = dir("/", () => [textFile("/goal", () => "try a mount\n"), inbox]);
	const server = new Server({ owner: "user", attach: () => root });
	await server.announce(`unix!${p.socket}`);
	cleanups.push(() => server.close());
	return { ...p, posts };
}

const mounts = () => execFileSync("cat", ["/proc/self/mountinfo"], { encoding: "utf8" });
const until = async (what: () => boolean, ms = 8000) => {
	const end = Date.now() + ms;
	while (!what()) {
		if (Date.now() > end) throw new Error("it did not happen in time");
		await new Promise((r) => setTimeout(r, 25));
	}
};
/** Mount, and unmount when the test ends. */
const mounted = async (opts: Parameters<typeof mountRun>[0]): Promise<Mount> => {
	const m = await mountRun(opts);
	cleanups.push(() => m.unmount());
	return m;
};

/** An environment whose PATH starts with a folder that has a fake 9pfuse, a script with this body. */
async function fake(root: string, body: string): Promise<NodeJS.ProcessEnv> {
	const bin = join(root, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "9pfuse"), `#!/bin/sh\n${body}\n`);
	await chmod(join(bin, "9pfuse"), 0o755);
	return { ...process.env, PATH: `${bin}:${process.env.PATH}` };
}

describe("find9pfuse", () => {
	it("looks on PATH, in $PLAN9, and beside plan9port's 9 command", async () => {
		const { root } = place();
		const env = await fake(root, "exit 1");
		expect(await find9pfuse(env)).toBe(join(root, "bin", "9pfuse"));

		const plan9 = join(root, "plan9");
		mkdirSync(join(plan9, "bin"), { recursive: true });
		for (const f of ["9", "9pfuse"]) {
			writeFileSync(join(plan9, "bin", f), "#!/bin/sh\n");
			await chmod(join(plan9, "bin", f), 0o755);
		}
		const path = join(root, "path");
		mkdirSync(path);
		expect(await find9pfuse({ PATH: path, PLAN9: plan9 })).toBe(join(plan9, "bin", "9pfuse"));
		// Homebrew links only 9, which lives beside the rest.
		await symlink(join(plan9, "bin", "9"), join(path, "9"));
		expect(await find9pfuse({ PATH: path })).toBe(join(plan9, "bin", "9pfuse"));
	});
});

describe("mountRun refuses", () => {
	it("a folder in the project, one that is not empty, and says what 9pfuse lacks", async () => {
		const { root, socket, project, home } = place();
		const env = await fake(root, "echo 'exec fusermount: No such file or directory' >&2; exit 1");
		const to = (folder: string) => mountRun({ socket, project, folder, env });

		await expect(to(join(project, "files"))).rejects.toThrow(/files is in the project, where a search or a git add/);
		// Through a link too.
		await symlink(project, join(home, "link"));
		await expect(to(join(home, "link", "files"))).rejects.toThrow("is in the project");
		expect(readdirSync(project)).toEqual([]);

		writeFileSync(join(home, "notes.txt"), "mine\n");
		await expect(to(home)).rejects.toThrow(`${home} is not empty`);

		const missing = process.platform === "linux" ? "install the package fuse3" : "macFUSE is not installed";
		await expect(to(join(home, "swarm"))).rejects.toThrow(missing);
		// Nothing is mounted, so nothing is listed.
		expect(foldersOf(socket)).toEqual([]);
	});

	it("with 9pfuse's own words when it fails another way", async () => {
		const { root, socket, project, home } = place();
		const env = await fake(root, "echo '9pfuse: dial unix!x: No such file or directory' >&2; exit 1");
		const folder = join(home, "swarm");
		await expect(mountRun({ socket, project, folder, env })).rejects.toThrow(
			"9pfuse could not mount the files: 9pfuse: dial unix!x: No such file or directory",
		);
	});
});

describe.skipIf(!FUSE)("mountRun, with FUSE", { timeout: 40_000 }, () => {
	it("mounts the files for a shell, lists the folder for the guards, and leaves an empty folder", async () => {
		const { socket, project, home } = await served();
		// A name with a space, reached through a link, made on the way.
		await symlink(home, `${home}-link`);
		const folder = join(`${home}-link`, "my swarm", "files");
		const m = await mounted({ socket, project, folder });
		expect(m.folder).toBe(folder);
		expect(foldersOf(socket)).toEqual([folder, join(home, "my swarm", "files")]);
		expect((await run("cat", [join(folder, "goal")])).stdout).toBe("try a mount\n");

		await m.unmount();
		expect(mounts()).not.toContain(home);
		expect(readdirSync(folder)).toEqual([]);
		expect(foldersOf(socket)).toEqual([]);
		// The second time is as good as the first.
		await m.unmount();
		const again = await mounted({ socket, project, folder });
		expect(await readFile(join(again.folder, "goal"), "utf8")).toBe("try a mount\n");
	});

	it("lets a program that waits in the folder go when it is unmounted", async () => {
		const { socket, project, home, posts } = await served();
		const folder = join(home, "swarm");
		const m = await mounted({ socket, project, folder });
		const cat = run("cat", [join(folder, "inbox")]).then(
			() => "ended",
			() => "failed",
		);
		await until(() => posts.waiting > 0);
		await m.unmount();
		expect(await cat).toBe("failed");
		expect(mounts()).not.toContain(home);
	});

	it("frees this process from a synchronous call on its own files, and says so", async () => {
		const { socket, project, home } = await served();
		const folder = join(home, "swarm");
		const lost: string[] = [];
		await mounted({ socket, project, folder, onLost: (why) => lost.push(why) });
		const start = Date.now();
		// Nobody can answer this: the process that would is waiting for the answer.
		expect(() => statSync(join(folder, "never-asked"))).toThrow(/ECONNABORTED|ENOTCONN/);
		expect(Date.now() - start).toBeLessThan(8000);
		await until(() => lost.length > 0);
		expect(lost).toEqual([expect.stringContaining("Pi was waiting for a file in it")]);
		expect(mounts()).not.toContain(home);
		expect(foldersOf(socket)).toEqual([]);
	});

	it("notices that the user unmounted the folder", async () => {
		const { socket, project, home } = await served();
		const folder = join(home, "swarm");
		const lost: string[] = [];
		await mounted({ socket, project, folder, onLost: (why) => lost.push(why) });
		execFileSync("fusermount", ["-u", folder]);
		await until(() => lost.length > 0);
		expect(lost).toEqual(["it was unmounted, or 9pfuse ended."]);
	});

	it("refuses a folder where another run is mounted, and takes over one whose 9pfuse died", async () => {
		const a = await served();
		const b = await served();
		const folder = join(a.home, "swarm");
		await mounted({ socket: a.socket, project: a.project, folder });
		const second = { socket: b.socket, project: b.project, folder };
		await expect(mountRun(second)).rejects.toThrow(`something is mounted at ${folder} already`);
		expect((await run("cat", [join(folder, "goal")])).stdout).toBe("try a mount\n");

		// Without a watch, a killed 9pfuse leaves a mount that answers nothing.
		const other = join(b.home, "swarm");
		mkdirSync(other);
		const fuse = (await find9pfuse())!;
		await new Promise((r) => spawn(fuse, [`unix!${a.socket}`, other], { stdio: "ignore" }).on("exit", r));
		expect(mounts()).toContain(other);
		await run("pkill", ["-9", "-f", `unix!${a.socket} ${other}`]);
		await expect(run("ls", [other])).rejects.toThrow("not connected");
		await mounted({ ...second, folder: other });
		expect((await run("cat", [join(other, "goal")])).stdout).toBe("try a mount\n");
	});

	it("takes the folder away when the process that serves it is killed", async () => {
		const { socket, project, home } = place();
		const folder = join(home, "swarm");
		// A process of its own, which loads the extension's TypeScript the way Pi does: with Pi's own jiti.
		const src = new URL("../src/", import.meta.url).pathname;
		const jiti = pathToFileURL(createRequire(realpathSync(CLI)).resolve("jiti")).href;
		const script = `
			import { createJiti } from "${jiti}";
			const load = (file) => createJiti("${src}", { fsCache: false }).import("${src}" + file);
			const { mountRun } = await load("mount.ts");
			const { Server } = await load("ninep/server.ts");
			const { dir, textFile } = await load("ninep/tree.ts");
			const [socket, project, folder] = process.argv.slice(-3);
			const root = dir("/", () => [textFile("/goal", () => "try a mount\\n")]);
			const server = new Server({ owner: "user", attach: () => root });
			await server.announce("unix!" + socket);
			await mountRun({ socket, project, folder });
			console.log("mounted");
		`;
		const child = spawn(process.execPath, ["--input-type=module", "-e", script, socket, project, folder], {
			stdio: ["ignore", "pipe", "inherit"],
		});
		cleanups.push(() => child.kill("SIGKILL"));
		await new Promise((mounted, failed) => {
			child.stdout.once("data", mounted);
			child.once("exit", (code) => failed(new Error(`it ended before it mounted anything (${code})`)));
		});
		expect((await run("cat", [join(folder, "goal")])).stdout).toBe("try a mount\n");
		child.kill("SIGKILL");
		await until(() => !mounts().includes(home));
		expect(readdirSync(folder)).toEqual([]);
	});
});
