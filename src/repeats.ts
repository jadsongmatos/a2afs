// What a member says over and over. A model that is stuck may post the same thing on and on, for as long as
// its run lasts, and everyone reads each post. Its own process, which knows what else it does, refuses it
// the third time in a row: the board cannot tell that from news in the same words.

/** What post_message was called with, as far as this goes. */
interface Said {
	text: string;
	to?: string[];
	[field: string]: unknown;
}

/** A post without what makes no difference. In one to no one, that is also the number a stuck model gives each. */
function gist({ text, ...more }: Said): string {
	const toNoOne = !more.to?.length && !text.includes("@");
	return JSON.stringify([text.replace(toNoOne ? /[\d\s]+/g : /\s+/g, " ").trim(), Object.entries(more).sort()]);
}

/** Follows what a member posts, and refuses the same a third time while it does nothing else. */
export function repeats() {
	let last: { seq: number; gist: string }[] = [];
	return {
		/** It did something else, or was woken: what it says from here on is about that. */
		did(): void {
			last = [];
		},
		/** Throws when its last two posts were this one. */
		check(post: Said): void {
			const now = gist(post);
			const same = last.slice(-2).filter((p) => p.gist === now);
			if (same.length === 2)
				throw new Error(
					`Post not sent: #${same[0]!.seq} and #${same[1]!.seq} say the same, and you have done nothing since. Say what is new, or go on with your work. With nothing left to do, call swarm_wait.`,
				);
		},
		sent(post: Said, seq: number): void {
			last.push({ seq, gist: gist(post) });
		},
	};
}
