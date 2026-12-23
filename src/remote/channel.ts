// The connection between two computers: TLS, with a key that only the two of them can compute.
//
// A computer speaks with its user's key (identity.ts), and its user keeps the public keys of the
// other computers it accepts (hosts.ts). From its own secret key and the other's public key, each end
// derives the same 32 bytes (Diffie-Hellman, as Nostr's NIP-44 does), and TLS uses them as its
// pre-shared key (RFC 4279, with RFC 5489's ephemeral exchange). There are no certificates. So:
//
//	- whoever completes the handshake holds one of the two secret keys: both ends are known, before
//	  anything is served, and an address or a name in the DNS proves nothing;
//	- everything is encrypted, and anything changed, added or repeated on the way ends the connection.
//	  Someone in the middle can delay or cut it, and see which two public keys talk, when and how much;
//	- a key stolen later does not open a connection recorded before, since each has its own exchange.
//
// The one that dials says which end asks and which end serves, as TLS's application protocol: a
// computer that cannot be dialed (a laptop behind a router) serves its files on a connection it makes.
import { constants, hkdfSync } from "node:crypto";
import type { Socket } from "node:net";
import { connect, createServer, getCiphers, type TLSSocket } from "node:tls";
import type { Signer } from "../identity.ts";
import { parseDial } from "../ninep/dial.ts";

/** What the end that dialed does on a connection: `ask` uses the other's files, `serve` serves its own. */
export type Way = "ask" | "serve";

const PROTOCOL: Record<Way, string> = { ask: "swarmfs-9p", serve: "swarmfs-9p-back" };

/** One version and one cipher, so there is nothing weaker to agree on. */
const SUITE = {
	minVersion: "TLSv1.2",
	maxVersion: "TLSv1.2",
	ciphers: "ECDHE-PSK-CHACHA20-POLY1305",
} as const;

const KEY = /^[0-9a-f]{64}$/;

/** Why this runtime cannot make such a connection, or undefined when it can. */
export const linkProblem = (): string | undefined =>
	getCiphers().includes(SUITE.ciphers.toLowerCase()) && !process.versions.bun
		? undefined
		: `this program's runtime has no ${SUITE.ciphers}, which connects two computers: run Pi with Node`;

/**
 * The key of a connection that `client` dials to `server`, for the holder of either secret key
 * (`signer`). Both public keys go in, in their roles, so that a connection to one end can never be
 * passed off as one from it.
 */
export function linkKey(signer: Signer, client: string, server: string): Buffer {
	const other = signer.pubkey === client ? server : client;
	return Buffer.from(hkdfSync("sha256", signer.shared(other), "swarmfs between computers", `${client} ${server}`, 32));
}

export interface Listener {
	/** Where it listens, with the port it got. */
	readonly dial: string;
	/** Listen no more, and close every connection that came in. */
	close(): Promise<void>;
}

/** Listen at `dial` (tcp!<ip>!<port>). A connection is handed over once its end has proved an accepted key. */
export async function listenTls(
	dial: string,
	opts: {
		signer: Signer;
		/** Whether the user has accepted this public key. */
		accepted(pubkey: string): boolean;
		connected(sock: TLSSocket, pubkey: string, way: Way): void;
		/** The most connections at once, those that have proved nothing yet among them. */
		connections: number;
		/** How long an end may take to prove its key. */
		handshakeMs: number;
	},
): Promise<Listener> {
	const where = parseDial(dial);
	if ("path" in where) throw new Error(`cannot listen at ${dial}: use tcp!<ip>!<port>`);
	const proved = new WeakMap<TLSSocket, string>();
	// The key of each accepted computer, worked out once: whoever knows its public key can ask for it.
	const keys = new Map<string, Buffer>();
	const keyOf = (pubkey: string): Buffer => {
		const key = keys.get(pubkey) ?? linkKey(opts.signer, pubkey, opts.signer.pubkey);
		keys.set(pubkey, key);
		return key;
	};
	const server = createServer({
		...SUITE,
		ALPNProtocols: Object.values(PROTOCOL),
		// A session taken up again would skip the check of the key, and so would a new handshake inside one.
		secureOptions: constants.SSL_OP_NO_TICKET | constants.SSL_OP_NO_RENEGOTIATION,
		handshakeTimeout: opts.handshakeMs,
		pskCallback(sock, identity) {
			if (!KEY.test(identity) || !opts.accepted(identity)) return null;
			proved.set(sock, identity);
			return keyOf(identity);
		},
	});
	server.maxConnections = opts.connections;
	const socks = new Set<Socket>();
	server.on("connection", (sock: Socket) => {
		socks.add(sock);
		sock.on("close", () => socks.delete(sock));
	});
	server.on("tlsClientError", (_err, sock) => sock.destroy());
	server.on("secureConnection", (sock) => {
		sock.on("error", () => {});
		const pubkey = proved.get(sock);
		const way = (Object.keys(PROTOCOL) as Way[]).find((w) => PROTOCOL[w] === sock.alpnProtocol);
		if (!pubkey || !way) return void sock.destroy();
		sock.setNoDelay(true);
		opts.connected(sock, pubkey, way);
	});
	await new Promise<void>((res, rej) => {
		server.once("error", rej);
		server.listen(where.port, where.host, () => {
			server.off("error", rej);
			server.on("error", () => {});
			res();
		});
	});
	const at = server.address();
	return {
		dial: `tcp!${where.host}!${typeof at === "object" && at ? at.port : where.port}`,
		close: () =>
			new Promise((res) => {
				server.close(() => res());
				for (const s of socks) s.destroy();
			}),
	};
}

/** Why connecting failed, in words. The end that refused gives a TLS alert, which is not proof of who sent it. */
function reason(err: NodeJS.ErrnoException, timedOut: boolean): string {
	const text = `${err.code ?? ""} ${err.message}`;
	if (timedOut) return "no answer";
	if (/unknown.?psk.?identity/i.test(text)) return "it has not accepted this computer's key";
	if (/bad.?record.?mac|decrypt/i.test(text)) return "it does not have the key you accepted for it";
	if (/no.?application.?protocol/i.test(text)) return "it runs a version of swarmfs that this one cannot talk to";
	if (err.code === "ECONNREFUSED") return "connection refused";
	if (err.code === "ECONNRESET") return "it closed the connection";
	return err.message.split("\n")[0]!;
}

/** Dial the computer whose key is `pubkey` at `dial` (tcp!<ip>!<port>), and prove both keys. */
export async function dialTls(
	dial: string,
	opts: { signer: Signer; pubkey: string; way: Way; signal: AbortSignal },
): Promise<TLSSocket> {
	const { signer, pubkey, way, signal } = opts;
	const where = parseDial(dial);
	if ("path" in where) throw new Error(`cannot dial ${dial}: use tcp!<ip>!<port>`);
	const sock = connect({
		host: where.host,
		port: where.port,
		...SUITE,
		ALPNProtocols: [PROTOCOL[way]],
		pskCallback: () => ({ psk: linkKey(signer, signer.pubkey, pubkey), identity: signer.pubkey }),
		// There is no certificate to compare with a name: the pre-shared key is what proves the other end.
		checkServerIdentity: () => undefined,
	});
	const stop = () => sock.destroy(new Error("interrupted"));
	try {
		await new Promise<void>((res, rej) => {
			if (signal.aborted) stop();
			signal.addEventListener("abort", stop, { once: true });
			sock.once("secureConnect", res);
			sock.once("error", rej);
			sock.once("close", () => rej(new Error("it closed the connection")));
		});
		if (sock.alpnProtocol !== PROTOCOL[way] || sock.getCipher().name !== SUITE.ciphers)
			throw new Error("it runs a version of swarmfs that this one cannot talk to");
	} catch (err) {
		sock.on("error", () => {});
		sock.destroy();
		throw new Error(reason(err as NodeJS.ErrnoException, signal.aborted));
	} finally {
		signal.removeEventListener("abort", stop);
	}
	sock.on("error", () => {});
	sock.setNoDelay(true);
	return sock;
}
