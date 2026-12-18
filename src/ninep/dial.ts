// Plan 9 dial strings: net!address[!service]. Only the two nets this project uses: `unix!/path`
// for a Unix socket and `tcp!host!port` for TCP (`net!` is taken as tcp, and `*` as every address).

export type DialTarget = { path: string } | { host: string; port: number };

export function parseDial(dial: string): DialTarget {
	const [net, addr, port, ...rest] = dial.split("!");
	if (net === "unix" && addr && port === undefined) return { path: addr };
	if ((net === "tcp" || net === "net") && addr && port && !rest.length && /^\d+$/.test(port)) {
		const n = Number(port);
		if (n <= 65535) return { host: addr === "*" ? "0.0.0.0" : addr, port: n };
	}
	throw new Error(`Bad dial string ${JSON.stringify(dial)}: use unix!/path or tcp!host!port`);
}
