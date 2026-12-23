// What the extension itself says on standard output, when Pi has no screen (`pi -p`).
import { writeSync } from "node:fs";

/**
 * Print an answer of the extension's own. In print mode, Pi sends what goes to process.stdout to standard
 * error: only what the model says goes out there, and here no model runs.
 */
export async function print(text: string): Promise<void> {
	const bytes = Buffer.from(text);
	for (let at = 0; at < bytes.length; )
		try {
			at += writeSync(1, bytes, at);
		} catch (err) {
			const { code } = err as NodeJS.ErrnoException;
			// Its reader has what it wants and has left, as `head` does.
			if (code === "EPIPE") return;
			// A pipe that is full now.
			if (code !== "EAGAIN") throw err;
			await new Promise((r) => setTimeout(r, 10));
		}
}
