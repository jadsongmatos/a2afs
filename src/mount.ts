// A run's files as an ordinary folder, for /swarm mount: plan9port's 9pfuse mounts the user's
// socket (board/files.ts), so what is written in the folder is posted as the user.
//
// This very process serves the files. If it made a synchronous file call on the folder, it would
// wait for an answer that only it can give, for good; and Pi completes file names with such calls.
// So a small shell process keeps watch over each mount. When this process stays blocked, the watch
// kills 9pfuse, which fails the call and sets the process free. The watch also takes the folder
// away when it is told to, and when this process is gone.
import { execFile, spawn } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import { access, mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { inside } from "./paths.ts";

const run = promisify(execFile);

/** Where plan9port says to install itself. */
const PLAN9 = "/usr/local/plan9";
/** How long to wait for 9pfuse to mount, for the folder to answer, and for it to go away, in ms. */
const PATIENCE_MS = 10_000;
/** How often this process tells the watch that it is not blocked, in ms. */
const BEAT_MS = 500;

/**
 * The watch, run by bash as a child of this process: `$1` is 9pfuse's pid and `$2` the folder. A
 * line on its input says that this process still runs its event loop; `quit` asks it to take the
 * folder away. It says why it ended: `quit`, `blocked` (this process stopped answering), or `gone`
 * (this process ended, or 9pfuse did).
 *
 * A process waiting on a FUSE file system shows it in /proc/<pid>/wchan, so two silent seconds are
 * enough to tell; without that sign, only a long silence is. A process stopped by Ctrl-Z is silent
 * too, and is no reason to take the folder away.
 */
const WATCH = `
pid=$1 folder=$2 miss=0 why=gone
stopped() {
	case $at in
	*signal_stop*) return 0 ;;
	esac
	case $(ps -o state= -p "$PPID" 2>/dev/null) in
	T*) return 0 ;;
	esac
	return 1
}
while kill -0 "$pid" 2>/dev/null; do
	read -r -t 1 line
	got=$?
	if [ "$got" -eq 0 ]; then
		miss=0
		[ "$line" = quit ] && why=quit && break
		continue
	fi
	kill -0 "$PPID" 2>/dev/null || break
	miss=$((miss + 1)) at=
	{ read -r at <"/proc/$PPID/wchan"; } 2>/dev/null
	case $at in
	*request_wait*) limit=2 ;;
	*) limit=15 ;;
	esac
	[ "$miss" -lt "$limit" ] && continue
	stopped && miss=0 && continue
	why=blocked
	kill -9 "$pid" 2>/dev/null
	break
done
{
	if command -v fusermount; then
		fusermount -u -z -- "$folder"
	else
		umount "$folder" || umount -f "$folder"
	fi
	n=0
	while kill -0 "$pid" && [ "$n" -lt 10 ]; do
		sleep 0.1
		n=$((n + 1))
	done
	kill -9 "$pid"
} >/dev/null 2>&1
echo "$why"
`;

/** Beside the user's socket: the folders it is mounted in, a path a line, for the guards (home.ts). */
const LIST = "mounts";

/** The folders the user's socket is mounted in now, each as the user gave it and with its links followed. */
export function foldersOf(socket: string): string[] {
	try {
		return readFileSync(join(dirname(socket), LIST), "utf8")
			.split("\n")
			.filter(Boolean);
	} catch {
		return [];
	}
}

export interface MountOpts {
	/** The run's socket for the user. Its folder is the run's own, and goes with the run. */
	socket: string;
	/** Where to mount it: an absolute path. */
	folder: string;
	/** The project's folder, where the files may not be mounted. */
	project: string;
	/** Called once, with the reason, when the folder went away though nobody called unmount(). */
	onLost?: (why: string) => void;
	env?: NodeJS.ProcessEnv;
}

export interface Mount {
	readonly folder: string;
	/** Take the folder away. A program still reading one of its files gets an error, a second later. */
	unmount(): Promise<void>;
}

const exists = (path: string, mode = constants.F_OK) =>
	access(path, mode).then(
		() => true,
		() => false,
	);

const within = <T>(ms: number, work: Promise<T>, late: () => T | Promise<T>): Promise<T> => {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<T>((resolve, reject) => {
		timer = setTimeout(() => Promise.resolve().then(late).then(resolve, reject), ms);
	});
	return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
};

/**
 * 9pfuse's path: on PATH, in $PLAN9, beside plan9port's `9` command, which is all that some
 * packages put on PATH, or where plan9port says to install itself.
 */
export async function find9pfuse(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
	const path = (env.PATH ?? "").split(delimiter).filter((d) => isAbsolute(d));
	const nines = await Promise.all(path.map((d) => realpath(join(d, "9")).then(dirname, () => undefined)));
	const dirs = [...path, ...(env.PLAN9 ? [join(env.PLAN9, "bin")] : []), ...nines, join(PLAN9, "bin")];
	for (const d of dirs) {
		const file = d && join(d, "9pfuse");
		if (file && (await exists(file, constants.X_OK))) return file;
	}
	return undefined;
}

/** `folder` with its links followed, as far as it exists. A dead mount does not answer, but its parent does. */
const resolved = (folder: string): Promise<string> =>
	realpath(folder).catch(async () => join(await resolved(dirname(folder)), basename(folder)));

/** The type of what is mounted at `folder` (`fuse`), from the system's own list: the folder itself may not answer. */
async function mountedAt(folder: string): Promise<string | undefined> {
	if (process.platform === "linux") {
		// 56 28 0:42 / /home/me/my\040folder rw,nosuid - fuse /dev/fuse rw
		const table = await readFile("/proc/self/mountinfo", "utf8").catch(() => "");
		for (const line of table.split("\n").reverse()) {
			const at = line
				.split(" ")[4]
				?.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(Number.parseInt(o, 8)));
			if (at === folder) return line.split(" - ")[1]?.split(" ")[0] ?? "";
		}
		return undefined;
	}
	const { stdout } = await run("mount").catch(() => ({ stdout: "" }));
	for (const line of stdout.split("\n").reverse()) {
		const m = / on (.+) \(([^,)]+)/.exec(line);
		if (m && m[1] === folder) return m[2];
	}
	return undefined;
}

/** What a mount whose 9pfuse, or whose server, is gone answers. */
const DEAD = new Set(["ENOTCONN", "ECONNABORTED", "ENXIO", "EIO"]);

/** Make sure `folder` is an empty folder with nothing mounted there, taking a dead mount away. */
async function prepare(folder: string, env: NodeJS.ProcessEnv): Promise<void> {
	if ((await mountedAt(folder))?.includes("fuse")) {
		const why = await within(
			2000,
			stat(folder).then(
				() => "",
				(err: NodeJS.ErrnoException) => err.code ?? "",
			),
			() => "",
		);
		if (DEAD.has(why)) {
			await run("fusermount", ["-u", "-z", "--", folder], { env }).catch(() =>
				run("umount", [folder], { env }).catch(() => {}),
			);
			// 9pfuse, which has just noticed, may be unmounting it too.
			for (let i = 0; i < 20 && (await mountedAt(folder)) !== undefined; i++)
				await new Promise((r) => setTimeout(r, 50));
		}
	}
	if ((await mountedAt(folder)) !== undefined)
		throw new Error(`something is mounted at ${folder} already, such as another run's files`);
	await mkdir(folder, { recursive: true });
	if ((await readdir(folder)).length) throw new Error(`${folder} is not empty`);
}

/** The pid of the 9pfuse that serves `folder`: it detaches from the process that started it. */
async function pidOf(addr: string, folder: string): Promise<number | undefined> {
	if (process.platform === "linux") {
		for (const p of await readdir("/proc")) {
			if (!/^\d+$/.test(p)) continue;
			const args = (await readFile(`/proc/${p}/cmdline`, "utf8").catch(() => "")).split("\0").slice(-3, -1);
			if (args[0] === addr && args[1] === folder) return Number(p);
		}
		return undefined;
	}
	const pattern = `${addr} ${folder}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const { stdout } = await run("pgrep", ["-f", pattern]).catch(() => ({ stdout: "" }));
	return Number(stdout.split("\n")[0]) || undefined;
}

/** Why 9pfuse failed, from what it said, with what to install when something it needs is missing. */
function reason(said: string): string {
	const text = said.replace(/^.*mountfuse: unexpected EOF$/m, "").trim();
	const linux = process.platform === "linux";
	if (/exec (fusermount|.*fuse\w*):/.test(text))
		return linux
			? `FUSE's fusermount is not installed: install the package fuse3 (Debian, Ubuntu) or fuse (Fedora). ${text}`
			: `macFUSE is not installed: see https://macfuse.github.io. ${text}`;
	if (/device not found/.test(text)) return `this machine has no FUSE device (/dev/fuse). ${text}`;
	return text;
}

/**
 * Mount a run's files, as the user, in `folder`, which is made if it does not exist and must be
 * empty. Throws, with the reason in words, when it cannot.
 */
export async function mountRun(opts: MountOpts): Promise<Mount> {
	const env = opts.env ?? process.env;
	const addr = `unix!${opts.socket}`;
	const at = await resolved(opts.folder);
	if (inside(await resolved(opts.project), at))
		throw new Error(
			`${opts.folder} is in the project, where a search or a git add would read these files too. Choose a folder outside it, such as ~/swarm.`,
		);
	const fuse = await find9pfuse(env);
	if (!fuse)
		throw new Error(
			"9pfuse was not found. It comes with plan9port: https://9fans.github.io/plan9port. Install that in /usr/local/plan9, or put its bin folder on PATH.",
		);
	await prepare(at, env);

	const list = join(dirname(opts.socket), LIST);
	await writeFile(list, `${[...new Set([opts.folder, at])].join("\n")}\n`, { mode: 0o600 });
	let pid: number;
	try {
		pid = await start(fuse, addr, at, join(dirname(opts.socket), "9pfuse.log"), env);
	} catch (err) {
		await rm(list, { force: true });
		throw err;
	}

	const watch = spawn("bash", ["-c", WATCH, "swarmfs-mount", String(pid), at], {
		cwd: "/",
		detached: true,
		stdio: ["pipe", "pipe", "ignore"],
		env,
	});
	let why = "";
	watch.stdout.on("data", (d) => {
		why += d;
	});
	// The watch may end first: a beat then finds its input closed, and "close" below says the rest.
	watch.stdin.on("error", () => {});
	const beat = setInterval(() => watch.stdin.write("\n"), BEAT_MS);
	for (const h of [beat, watch, watch.stdin as Socket, watch.stdout as Socket]) h.unref();
	// Until the files answer, what goes wrong is thrown; after unmount() is called, nothing is.
	let quiet = true;
	const ended = new Promise<void>((resolve) => {
		watch.on("error", () => resolve());
		watch.on("close", () => resolve());
	}).then(async () => {
		clearInterval(beat);
		await rm(list, { force: true }).catch(() => {});
		if (quiet) return;
		opts.onLost?.(
			why.trim() === "blocked"
				? "Pi was waiting for a file in it, and Pi itself serves those files, so it would have hung for good. Use the folder from a shell."
				: "it was unmounted, or 9pfuse ended.",
		);
	});
	const unmount = async () => {
		quiet = true;
		watch.stdin.write("quit\n");
		await within(PATIENCE_MS, ended, () => {});
	};
	const wrong = await within(
		PATIENCE_MS,
		readFile(join(at, "goal")).then(
			() => "",
			(err: Error) => err.message,
		),
		() => "they do not answer",
	);
	if (wrong) {
		await unmount();
		throw new Error(`the files were mounted at ${opts.folder}, but cannot be read: ${wrong}`);
	}
	quiet = false;
	return { folder: opts.folder, unmount };
}

/**
 * Start 9pfuse and return its pid once it has mounted the folder. It detaches then, and the process
 * started here ends. Neither Ctrl-C in Pi's terminal nor the project's folder should matter to it,
 * so it gets a session of its own and the root folder; it keeps `log` open for what it has to say.
 */
async function start(fuse: string, addr: string, folder: string, log: string, env: NodeJS.ProcessEnv): Promise<number> {
	const out = await open(log, "w", 0o600);
	const status = await within(
		PATIENCE_MS,
		new Promise<string>((resolve) => {
			const p = spawn(fuse, [addr, folder], { cwd: "/", detached: true, stdio: ["ignore", out.fd, out.fd], env });
			p.on("error", (err) => resolve(err.message));
			p.on("exit", (code, signal) => resolve(code === 0 ? "" : `it ended with ${signal ?? code}`));
		}),
		() => "it does not answer",
	).finally(() => out.close());
	const pid = status ? undefined : await pidOf(addr, folder);
	if (pid !== undefined) return pid;
	const said = await readFile(log, "utf8").catch(() => "");
	throw new Error(`9pfuse could not mount the files: ${reason(said) || status || "it ended at once"}`);
}
