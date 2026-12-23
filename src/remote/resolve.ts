// Where to dial another computer: its addr= in the hosts file (hosts.ts), as the IP addresses to try.
// As Plan 9's cs does, a name is looked up in ndb first, and only a name ndb does not have is asked of
// the DNS. An answer is only an address: which computer it is, its key says (channel.ts).
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { attrValues, type Entry } from "../ndb.ts";

/** The IP addresses of a name. Tests give their own, so that none asks a real DNS server. */
export type Lookup = (name: string) => Promise<string[]>;

/** Node's resolver: this computer's own, /etc/hosts and the DNS. */
export const nodeLookup: Lookup = async (name) => (await lookup(name, { all: true })).map((a) => a.address);

/** The most addresses tried for one name. */
const MANY = 8;

/** `dial` (tcp!<name or ip>!<port>) with each IP address the name has: its ip= in `entries`, else the DNS's. */
export async function dialsOf(dial: string, entries: readonly Entry[], ask: Lookup): Promise<string[]> {
	const [net, name = "", port] = dial.split("!");
	if (isIP(name)) return [dial];
	const known = entries
		.filter((e) => attrValues(e, "dom").includes(name) || attrValues(e, "sys").includes(name))
		.flatMap((e) => attrValues(e, "ip"));
	let ips = known.filter((ip) => isIP(ip));
	if (!ips.length) {
		try {
			ips = (await ask(name)).filter((ip) => isIP(ip));
		} catch (err) {
			throw new Error(`no address for ${name}: ndb has no ip= for it, and the DNS says ${(err as Error).message}`);
		}
	}
	if (!ips.length) throw new Error(`no address for ${name}`);
	return [...new Set(ips)].slice(0, MANY).map((ip) => `${net}!${ip}!${port}`);
}
