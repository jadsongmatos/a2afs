// A file that several processes change, each alone: the host's registry, and what is in the folder of an
// agent that is in the runs of two projects at once. Whoever changes it holds its lock meanwhile, a folder
// beside it, `<file>.lock`, which mkdir makes only once.
import { mkdirSync, rmdirSync, statSync } from "node:fs";

/** A lock is held for a moment. One that is older was left by a process that died while it held it. */
const LEFT_MS = 10_000;
/** How long the next one waits before each try, and how many times it tries. */
export const LOCK_WAIT_MS = 10;
export const LOCK_TRIES = 200;

export const lockOf = (file: string): string => `${file}.lock`;

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code;

/** Take the lock of `file`, unless another has it. */
export function tryLock(file: string): boolean {
	const lock = lockOf(file);
	try {
		mkdirSync(lock);
		return true;
	} catch (err) {
		if (codeOf(err) !== "EEXIST") throw err;
	}
	const made = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
	if (made !== undefined && Date.now() - made > LEFT_MS) unlock(file);
	return false;
}

/** Give the lock of `file` back. Another may have taken it for one that was left. */
export function unlock(file: string): void {
	try {
		rmdirSync(lockOf(file));
	} catch (err) {
		if (codeOf(err) !== "ENOENT") throw err;
	}
}

/** Read and write `file` in `change` while no other process does. This one waits for its turn, and does nothing else. */
export function alone<T>(file: string, change: () => T): T {
	const cell = new Int32Array(new SharedArrayBuffer(4));
	for (let i = 0; !tryLock(file); i++) {
		if (i >= LOCK_TRIES) throw new Error(`${file} is in use: remove ${lockOf(file)} if no Pi is using it`);
		Atomics.wait(cell, 0, 0, LOCK_WAIT_MS);
	}
	try {
		return change();
	} finally {
		unlock(file);
	}
}
